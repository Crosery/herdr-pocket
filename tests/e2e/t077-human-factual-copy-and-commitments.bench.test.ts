/**
 * Permanent Anti-Slop & Factual Human-Likeness Benchmark Suite for Unverified/Blocked Outcomes.
 *
 * Prevents engineering/self-training jargon regressions ("核查工具", "真实回执", "落盘",
 * "可自动触发且时间一致", "口头停止跟进", raw snake_case tool names) from leaking into
 * user-facing assistant replies or busy indicators, while verifying natural store-backed
 * factual phrasing passes CharacterEval + EQ-Bench scoring.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { evaluateHumanLikeness } from "../../apps/relay/src/assistant/humanLikeness.ts";
import {
  formatMissingDomainsReadCopy,
  formatUnbackedCommitmentCopy,
  formatUnverifiedReminderCancelCopy,
  formatUnverifiedReminderWriteCopy,
  formatUnverifiedStopFollowCopy,
} from "../../apps/relay/src/assistant/outcomeCopyAndBackfill.ts";
import {
  describeRelayBatchBusyLabel,
  describeRelayToolRunningTitle,
} from "../../apps/relay/src/assistant/toolRegistry.ts";

test("Benchmark H1: Engineering jargon & internal tool-name leaks MUST fail Anti-Slop rubric", () => {
  const roboticLeaks = [
    "刚才还没有调用对应领域的核查工具拿到真实回执，暂时不能确认已经查完。",
    "我目前还没有落盘可自动触发且时间一致的跟进任务或提醒记录，不能空口承诺后续跟进。",
    "对应的定时任务或提醒仍在生效中，尚未实际取消或标记完成，不能只口头停止跟进。",
    "我目前还没有落盘对应的日程任务、提醒或委托记录，需要先创建真实跟进任务后再确认。",
    "正在执行 image_generate，请稍候。",
  ];

  for (const sample of roboticLeaks) {
    const r = evaluateHumanLikeness(sample, { casualShortReply: true });
    assert.equal(r.passed, false, `Robotic jargon leak must FAIL gate: ${sample} (got ${JSON.stringify(r)})`);
    assert.ok(
      r.violations.some((v) => v.kind === "engineering_jargon_leak"),
      `Expected engineering_jargon_leak violation for: ${sample}`,
    );
  }
});

test("Benchmark H2: Production store-backed factual fallback copy & busy copy MUST pass Anti-Slop >= 85 with concrete user facts", () => {
  const nowMs = Date.parse("2026-12-29T15:00:00+08:00");
  const tomorrowNine = Date.parse("2026-12-30T09:00:00+08:00");

  const producedReplies: ReadonlyArray<{ label: string; text: string; mustInclude: string[] }> = [
    {
      label: "Calendar unreadable",
      text: formatMissingDomainsReadCopy({
        checkedDomains: [],
        missingDomains: ["calendar"],
        userQuery: "帮我看一下明天的日历",
        replyText: "已看完日历",
      }),
      mustInclude: ["日历"],
    },
    {
      label: "Calendar read but deployment logs unreadable",
      text: formatMissingDomainsReadCopy({
        checkedDomains: ["calendar"],
        missingDomains: ["logs"],
        userQuery: "核对日历和部署日志",
        replyText: "已看完日历和部署日志",
      }),
      mustInclude: ["日历", "部署日志"],
    },
    {
      label: "Reminder cancel failed with real scheduled time",
      text: formatUnverifiedReminderCancelCopy({
        userQuery: "不用再提醒我提交周报了",
        reminders: [{ id: "r1", text: "提交周报", dueAt: tomorrowNine, createdAt: nowMs }],
        nowMs,
        notFoundError: false,
        conflictError: false,
      }),
      mustInclude: ["提交周报", "明早 9 点"],
    },
    {
      label: "Reminder save errored",
      text: formatUnverifiedReminderWriteCopy(true),
      mustInclude: ["提醒"],
    },
    {
      label: "Follow-up task missing",
      text: formatUnbackedCommitmentCopy({
        diagnosis: { kind: "none_created", requestedClock: { hour: 9, minute: 0 } },
        userQuery: "明天上午九点帮我跟进发布清单",
        replyText: "明天上午九点我会跟进发布清单。",
        nowMs,
      }),
      mustInclude: ["明早 9 点"],
    },
    {
      label: "Verbal stop while task still queued",
      text: formatUnverifiedStopFollowCopy({
        userQuery: "发布清单不用跟进了",
        tasks: [
          {
            id: "t1",
            title: "发布清单",
            dateKey: "2026-12-30",
            scheduledTime: "09:00",
            status: "todo",
            priority: "p2",
            executor: "assistant",
            triggerAssistant: true,
            createdAt: nowMs,
            updatedAt: nowMs,
          },
        ],
        reminders: [],
        nowMs,
      }),
      mustInclude: ["发布清单", "明早 9 点"],
    },
  ];

  for (const item of producedReplies) {
    for (const token of item.mustInclude) {
      assert.ok(item.text.includes(token), `${item.label} should mention "${token}", got: ${item.text}`);
    }
    const r = evaluateHumanLikeness(item.text, { casualShortReply: true });
    assert.ok(r.passed && r.score >= 85, `${item.label} must pass Anti-Slop >= 85, got ${JSON.stringify(r)} for "${item.text}"`);
  }

  // Busy copy benchmark: zero snake_case names, zero robotic "X 项操作"
  const imgTitle = describeRelayToolRunningTitle("image_generate", {});
  const batchTitle = describeRelayBatchBusyLabel([
    { name: "list_calendar_tasks", input: {} },
    { name: "image_generate", input: {} },
  ]);
  assert.equal(imgTitle, "生成图片");
  assert.doesNotMatch(batchTitle, /[a-z]+_[a-z]+|项操作/);
  assert.equal(evaluateHumanLikeness(batchTitle, { casualShortReply: true }).passed, true);
});
