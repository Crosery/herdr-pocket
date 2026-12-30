import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  classifyDemoNonActionableIntent,
  hasDemoCalendarAddIntent,
  hasDemoReminderIntent,
  parseDemoScheduleRequest,
  resolveDemoAgentDispatch,
  type Agent,
} from "../src/index.ts";

const REF_NOW_MS = new Date(2026, 11, 29, 15, 4, 0, 0).getTime(); // 2026-12-29 15:04 local

function makeBlockedAgents(): Agent[] {
  return [
    {
      key: "local/hc:fixture0",
      deviceId: "local",
      localId: "fixture0",
      source: "hc",
      harness: "codex",
      title: "整理说明文档",
      where: "文档库 / 主页",
      status: "blocked",
      updatedAt: REF_NOW_MS,
      isShell: false,
    },
    {
      key: "local/hc:fixture1",
      deviceId: "local",
      localId: "fixture1",
      source: "hc",
      harness: "codex",
      title: "检查报表汇总",
      where: "财务表 / 审核",
      status: "blocked",
      updatedAt: REF_NOW_MS,
      isShell: false,
    },
  ];
}

describe("T-35c shared deterministic demo intent & schedule engine", () => {
  test("parses Chinese and numeric dates, times, year rollovers, word-boundary compounds, and book titles into structured scheduledTime", () => {
    const cases: Array<[string, string, string, string]> = [
      ["帮我把明天上午 10 点的发版加到日历", "2026-12-30", "10:00", "发版"],
      ["把明天 18:35 的聚会加到日历", "2026-12-30", "18:35", "聚会"],
      ["把明天上午九点的复盘加到日历", "2026-12-30", "09:00", "复盘"],
      ["把明天下午三点半的复盘加到日历", "2026-12-30", "15:30", "复盘"],
      ["把明晚8点的复盘加到日历", "2026-12-30", "20:00", "复盘"],
      ["把明天上午9点一刻的复盘加到日历", "2026-12-30", "09:15", "复盘"],
      ["把明天上午九点零五分的站会加到日历", "2026-12-30", "09:05", "站会"],
      ["把明天十点三刻的评审加到日历", "2026-12-30", "10:45", "评审"],
      ["把明天凌晨12点的备份加到日历", "2026-12-30", "00:00", "备份"],
      ["把后天19:30的聚会加到日历", "2026-12-31", "19:30", "聚会"],
      ["把大后天11点的复盘加到日历", "2027-01-01", "11:00", "复盘"],
      ["把12月31日11点的复盘加到日历", "2026-12-31", "11:00", "复盘"],
      ["把2027年1月1日11点的复盘加到日历", "2027-01-01", "11:00", "复盘"],
      ["把2027-01-01 11:00 的复盘加到日历", "2027-01-01", "11:00", "复盘"],
      ["在日历里添加明天上午10点的发版", "2026-12-30", "10:00", "发版"],
      ["把明天下午3点的特别会议加到日历", "2026-12-30", "15:00", "特别会议"],
      ["把明天下午4点的告别晚宴加到日历", "2026-12-30", "16:00", "告别晚宴"],
      ["把明天上午10点的《不必着急》读书会加到日历", "2026-12-30", "10:00", "《不必着急》读书会"],
    ];

    for (const [text, expectedDate, expectedClock, expectedTitle] of cases) {
      assert.equal(classifyDemoNonActionableIntent(text), null, `must not misclassify valid command: ${text}`);
      assert.equal(hasDemoCalendarAddIntent(text), true, `must recognize calendar intent: ${text}`);
      const parsed = parseDemoScheduleRequest(text, REF_NOW_MS);
      assert.equal(parsed.ok, true, `must parse cleanly: ${text}`);
      if (parsed.ok) {
        assert.equal(parsed.spec.dateKey, expectedDate, `dateKey mismatch for: ${text}`);
        assert.equal(parsed.spec.scheduledTime, expectedClock, `scheduledTime mismatch for: ${text}`);
        assert.equal(parsed.spec.title, expectedTitle, `title mismatch for: ${text}`);
        assert.doesNotMatch(parsed.spec.dateLabel, /[（(][^）)]*[（(]/, `no nested parens in dateLabel: ${parsed.spec.dateLabel}`);
      }
    }

    const tomorrowLabel = parseDemoScheduleRequest("帮我把明天上午 10 点的发版加到日历", REF_NOW_MS);
    assert.equal(tomorrowLabel.ok && tomorrowLabel.spec.dateLabel, "明天（12/30）");
    const crossYearLabel = parseDemoScheduleRequest("把大后天11点的复盘加到日历", REF_NOW_MS);
    assert.equal(crossYearLabel.ok && crossYearLabel.spec.dateLabel, "大后天（2027/1/1）");
    const isoLabel = parseDemoScheduleRequest("把2027-01-01 11:00 的复盘加到日历", REF_NOW_MS);
    assert.equal(isoLabel.ok && isoLabel.spec.dateLabel, "2027-01-01");
  });

  test("intercepts negations, cancellations, previews, quoted translations/polishes, and how-to questions before any write", () => {
    const blocked: Array<[string, "negation" | "meta_text" | "question"]> = [
      ["不要把明天的复盘加到日历", "negation"],
      ["先不用把明天的复盘加入日历", "negation"],
      ["先预览一下，把明天的复盘加到日历会是什么效果，不要实际创建。", "negation"],
      ["取消把明天的复盘加到日历的操作。", "negation"],
      ["别提醒我了", "negation"],
      ["不同意，别回复他。", "negation"],
      ["请润色这句话：“把明天10点的复盘加到日历”。", "meta_text"],
      ["把“帮我把明天上午10点的发版加到日历”翻译成英文。", "meta_text"],
      ["润色“10分钟后提醒我检查合同”", "meta_text"],
      ["翻译“替我回复他同意”这几个字。", "meta_text"],
      ["怎么把明天的发版加到日历？请告诉我步骤。", "question"],
      ["你能把会议加到日历吗？我只想知道这个功能怎么用。", "question"],
    ];

    for (const [text, expectedKind] of blocked) {
      assert.equal(classifyDemoNonActionableIntent(text), expectedKind, `wrong classification for: ${text}`);
      assert.equal(hasDemoCalendarAddIntent(text), false, `must block calendar write for: ${text}`);
      assert.equal(hasDemoReminderIntent(text), false, `must block reminder write for: ${text}`);
    }
  });

  test("rejects invalid dates, out-of-range clocks, invalid durations, and bare/ambiguous prompts without silent clamping", () => {
    const badDate = parseDemoScheduleRequest("把2027-02-29 10:00 的复盘加到日历", REF_NOW_MS);
    assert.deepEqual(badDate, { ok: false, kind: "invalid_date", raw: "2027-02-29" });

    const badClock1 = parseDemoScheduleRequest("把明天 25:88 的复盘加到日历", REF_NOW_MS);
    assert.equal(badClock1.ok, false);
    if (!badClock1.ok) assert.equal(badClock1.kind, "invalid_time");

    const badClock2 = parseDemoScheduleRequest("把明天 15:77 的复盘加到日历", REF_NOW_MS);
    assert.equal(badClock2.ok, false);
    if (!badClock2.ok) assert.equal(badClock2.kind, "invalid_time");

    const badClock3 = parseDemoScheduleRequest("把明天 26 点的复盘加到日历", REF_NOW_MS);
    assert.equal(badClock3.ok, false);
    if (!badClock3.ok) assert.equal(badClock3.kind, "invalid_time");

    const badClock4 = parseDemoScheduleRequest("明天25:90提醒我检查合同", REF_NOW_MS, { requireExplicitTime: true });
    assert.equal(badClock4.ok, false);
    if (!badClock4.ok) assert.equal(badClock4.kind, "invalid_time");

    const bare = parseDemoScheduleRequest("加到日历", REF_NOW_MS);
    assert.deepEqual(bare, { ok: false, kind: "empty_title" });

    const zeroMin = parseDemoScheduleRequest("0分钟后提醒我检查合同", REF_NOW_MS, { requireExplicitTime: true });
    assert.equal(zeroMin.ok, false);
    if (!zeroMin.ok) assert.equal(zeroMin.kind, "invalid_duration");

    const ambiguousReminder = parseDemoScheduleRequest("提醒我检查合同", REF_NOW_MS, { requireExplicitTime: true });
    assert.deepEqual(ambiguousReminder, { ok: false, kind: "missing_time" });
  });

  test("parses relative and exact reminder delays accurately without 1440-minute clamping", () => {
    const cases: Array<[string, number]> = [
      ["15分钟后提醒我检查合同", 15],
      ["一刻钟后提醒我检查合同", 15],
      ["半小时后提醒我检查合同", 30],
      ["2小时后提醒我检查合同", 120],
      ["1个半小时后提醒我检查合同", 90],
      ["1800分钟后提醒我检查合同", 1800],
      ["明天上午9点提醒我检查合同", 17 * 60 + 56],
    ];
    for (const [text, expectedMinutes] of cases) {
      assert.equal(hasDemoReminderIntent(text), true, `must recognize reminder intent: ${text}`);
      const parsed = parseDemoScheduleRequest(text, REF_NOW_MS, { requireExplicitTime: true });
      assert.equal(parsed.ok, true, `must parse reminder: ${text}`);
      if (parsed.ok) {
        assert.equal((parsed.spec.dueAtMs - REF_NOW_MS) / 60_000, expectedMinutes, `delta mismatch for: ${text}`);
        assert.equal(parsed.spec.title, "检查合同", `title mismatch for: ${text}`);
      }
    }
  });

  test("dispatches ONLY on unique explicit target matches and clarifies on missing or ambiguous targets (never blindly picks blocked[0])", () => {
    const agents = makeBlockedAgents();

    assert.equal(resolveDemoAgentDispatch("谁在等我？", agents).kind, "none");
    assert.equal(resolveDemoAgentDispatch("翻译“替我回复他同意”这几个字。", agents).kind, "none");
    assert.equal(resolveDemoAgentDispatch("可以，删除重复文件。", agents).kind, "none");
    assert.equal(resolveDemoAgentDispatch("不同意，别回复他。", agents).kind, "none");
    assert.equal(resolveDemoAgentDispatch("谁需要我回复他？", agents).kind, "none");

    const missing = resolveDemoAgentDispatch("通知那个不存在的项目，今天暂停。", agents);
    assert.equal(missing.kind, "not_found");

    const ambiguous = resolveDemoAgentDispatch("回复他没问题。", agents);
    assert.equal(ambiguous.kind, "ambiguous");

    const unique = resolveDemoAgentDispatch("帮我回复检查报表汇总，先跳过第一项。", agents);
    assert.equal(unique.kind, "matched");
    if (unique.kind === "matched") {
      assert.equal(unique.target.localId, "fixture1");
    }
  });
});
